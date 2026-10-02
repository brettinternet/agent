import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openService } from "./service.ts";

async function main() {
  const models = createModels();
  const provider = process.env.COMPUTER_PROVIDER ?? "faux";
  const modelId = process.env.COMPUTER_MODEL ?? "faux-1";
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
  } else if (provider === "openai" && process.env.OPENAI_API_KEY) {
    models.setProvider(openaiProvider());
  } else {
    throw new Error("Explicit provider credentials required");
  }
  if (!models.getModel(provider, modelId)) throw new Error("Unknown model");
  const service = await openService(
    process.env.COMPUTER_STATE_DIR ?? ".local/durable",
    models,
    { provider, modelId },
  );
  const report = (value: object) =>
    process.stdout.write(JSON.stringify(value) + "\n");
  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    process.stdin.destroy();
    await service.close();
  };
  process.once("SIGINT", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });
  report({ status: "ready", provider });
  try {
    let pending = "";
    process.stdin.setEncoding("utf8");
    for await (const chunk of process.stdin) {
      pending += chunk;
      for (;;) {
        const end = pending.indexOf("\n");
        if (end === -1) break;
        if (end > 32_768) throw new Error("Input too large");
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        try {
          const command = JSON.parse(line);
          switch (command.op) {
            case "input": {
              if (
                typeof command.id !== "string" ||
                typeof command.text !== "string"
              )
                throw new Error("Invalid input");
              const submission = await service.submit(
                command.id,
                command.text,
                command.mode,
              );
              report({ status: "accepted", submission: submission.id });
              break;
            }
            case "wait":
              await service.root.waitForIdle(context);
              report({ status: "idle" });
              break;
            case "remind":
              if (typeof command.text !== "string")
                throw new Error("Invalid reminder");
              await service.remind(command.due, command.text);
              report({ status: "scheduled" });
              break;
            case "stop":
              if (
                command.background !== undefined &&
                typeof command.background !== "boolean"
              )
                throw new Error("Invalid stop");
              await service.stop(command.background);
              report({ status: "stopped" });
              break;
            default:
              throw new Error("Unsupported command");
          }
        } catch {
          report({ status: "rejected" });
        }
      }
      if (pending.length > 32_768) throw new Error("Input too large");
    }
    if (pending.trim()) report({ status: "rejected" });
  } finally {
    await close();
  }
}

main().catch(() => {
  // Provider errors can contain private data. Never print arbitrary exceptions.
  process.stderr.write(
    "Computer service failed; check private configuration and store ownership.\n",
  );
  process.exitCode = 1;
});
