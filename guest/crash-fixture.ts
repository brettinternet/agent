// Synthetic subprocess only: never imported by the guest service.
import { Type } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  UserEntry,
} from "@earendil-works/pi-durable";
import { fake } from "./test-support.ts";
import { openStore } from "./store.ts";

// Keep the IPC channel referenced while the injected operation is suspended.
process.on("message", () => {});
const [directory, mode, phase] = process.argv.slice(2);
const hold = () => new Promise<never>(() => {});
const f = fake(
  phase === "first"
    ? [
        async () => {
          if (mode === "generation") {
            process.send!({ stage: "generation" });
            return hold();
          }
          return fauxAssistantMessage(fauxToolCall("synthetic_action", {}), {
            stopReason: "toolUse",
          });
        },
      ]
    : [fauxAssistantMessage("Recovered synthetic answer")],
);
const registry = createRegistry();
const tool = defineTool({
  name: "synthetic_action",
  description: "Synthetic crash-test action",
  parameters: Type.Object({}),
  replay: mode === "safe" ? "safe" : "unsafe",
  execute: async () => {
    process.send!({ stage: "tool" });
    if (phase === "first") return hold();
    return { content: [{ type: "text", text: "Synthetic tool result" }] };
  },
});
registry.install(defineExtension({ name: "crash-test", tools: [tool] }));
const store = await openStore(directory);
const harness = await Harness.open(
  store.storage,
  { models: f.models, registry },
  context,
);
const root = await harness.root(context, { agent: { model: f.model } });
const submission = await root.submit(
  {
    type: "input",
    requestId: "stable-crash-input",
    content: "Synthetic input",
  },
  context,
);
process.send!({ submission: submission.id });
const result = await submission.wait(context);
const entries = (await root.entries({}, 100, undefined, context)).items;
process.send!({
  status: result.status,
  users: entries.filter(UserEntry.is).length,
  interrupted: entries.some(
    (entry) =>
      entry.kind === "pi.tool-result" &&
      JSON.stringify(entry).includes("interrupted"),
  ),
});
await harness.close(context);
await store.release();
process.disconnect!();
