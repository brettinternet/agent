// Synthetic subprocess fixture for SIGKILL crash-recovery verification.
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  UserEntry,
} from "@earendil-works/pi-durable";
import { AgentConfigSchema } from "../config.ts";
import { openService } from "../service.ts";
import { openStore } from "../storage/store.ts";
import { fake } from "./test-support.ts";

const send = (payload: Record<string, unknown>) => {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
};

const [directory, mode, phase] = process.argv.slice(2);
if (!directory || !mode || !phase) {
  process.exit(2);
}

const hold = () => new Promise<never>(() => {});

if (mode === "multi-session") {
  let startedCount = 0;
  const f = fake(
    phase === "first"
      ? [
          async () => {
            startedCount += 1;
            if (startedCount === 2) send({ stage: "generation" });
            return hold();
          },
          async () => {
            startedCount += 1;
            if (startedCount === 2) send({ stage: "generation" });
            return hold();
          },
        ]
      : [fauxAssistantMessage("Recovered answer A"), fauxAssistantMessage("Recovered answer B")],
  );
  const service = await openService({
    directory,
    buildModels: () => f.models,
    model: f.model,
    config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
  });
  const secondary =
    service.getSession("sess_crash_alpha") ??
    (await service.createSession({ id: "sess_crash_alpha", title: "Alpha Project" }));

  const [mainSub, secSub] = await Promise.all([
    service.submit("multi-crash-main", "Main crash input", "followUp", { sessionId: "main" }),
    service.submit("multi-crash-sec", "Secondary crash input", "followUp", {
      sessionId: secondary.id,
    }),
  ]);
  send({
    submissions: { main: mainSub.id, secondary: secSub.id },
    sessions: service
      .listSessions()
      .map((s) => s.id)
      .sort(),
  });
  const [mainReply, secReply] = await Promise.all([
    service.waitForReply(mainSub),
    service.waitForReply(secSub),
  ]);
  const mainStats = await service.contextStats("main");
  const secStats = await service.contextStats(secondary.id);
  send({
    status: "done",
    mainText: mainReply?.text,
    secText: secReply?.text,
    mainTurns: mainStats.turns,
    secTurns: secStats.turns,
    sessions: service
      .listSessions()
      .map((s) => ({ id: s.id, title: s.title }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    traceSpanCount: service.telemetry.getSpans().length,
  });
  await service.close();
  process.exit(0);
}

const f = fake(
  phase === "first"
    ? [
        async () => {
          if (mode === "generation") {
            send({ stage: "generation" });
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
    send({ stage: "tool" });
    if (phase === "first") return hold();
    return { content: [{ type: "text", text: "Synthetic tool result" }] };
  },
});
registry.install(defineExtension({ name: "crash-test", tools: [tool] }));

const store = await openStore(directory);
const harness = await Harness.open(store.storage, { models: f.models, registry }, context);
const root = await harness.root(context, { agent: { model: f.model } });
const submission = await root.submit(
  {
    type: "input",
    requestId: "stable-crash-input",
    content: "Synthetic input",
  },
  context,
);
send({ submission: submission.id });
const result = await submission.wait(context);
const entries = (await root.entries({}, 100, undefined, context)).items;
send({
  status: result.status,
  users: entries.filter(UserEntry.is).length,
  interrupted: entries.some(
    (entry) => entry.kind === "pi.tool-result" && JSON.stringify(entry).includes("interrupted"),
  ),
});
await harness.close(context);
await store.release();
