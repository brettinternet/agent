import { createInterface } from "node:readline/promises";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { handleSlashCommand } from "./channels/commands.ts";
import { loadConfig } from "./config.ts";
import { buildAgentModels, resolveDeepModelSelection, resolveModelSelection } from "./models.ts";
import { openService } from "./service.ts";

async function chat() {
  const config = loadConfig(process.cwd(), process.env);
  const primary = resolveModelSelection(process.env, config.model);
  const deep = resolveDeepModelSelection(process.env, primary, config.model.deep);
  const { model, thinkingLevel } = primary;
  const stateDir = process.env.AGENT_STATE_DIR || ".state";

  const service = await openService({
    directory: stateDir,
    buildModels: (credentials) =>
      buildAgentModels(credentials, model.provider, process.env, model.modelId, [deep.model]),
    model,
    thinkingLevel,
    deepModel: deep.model,
    deepThinkingLevel: deep.thinkingLevel,
    config,
    onDeepJobComplete: (completion) => {
      const text =
        completion.status === "completed"
          ? (completion.text ?? "(no reply)")
          : `failed: ${completion.error ?? "unknown error"}`;
      process.stdout.write(`\n[deep:${completion.label}] ${text}\n\n`);
    },
    onApprovalRequested: (approval) => {
      process.stdout.write(
        `\n[approval required] ${approval.id}: ${approval.summary}\nUse /approve ${approval.id} or /deny ${approval.id}\n`,
      );
    },
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write(
    `agent (${model.provider}/${model.modelId}, thinking=${thinkingLevel}; deep=${deep.model.provider}/${deep.model.modelId}, thinking=${deep.thinkingLevel})\nCommands: /status, /deep <goal>, /think [level], /new, /compact, /approvals, /approve <id>, /deny <id>, /usage, /stop, /quit\n\n`,
  );

  try {
    for (;;) {
      let line: string;
      try {
        line = (await rl.question("you> ")).trim();
      } catch {
        break;
      }
      if (!line) continue;
      if (line === "/quit" || line === "/exit") break;
      if (line.startsWith("/")) {
        const space = line.indexOf(" ");
        const cmd = (space === -1 ? line.slice(1) : line.slice(1, space)).toLowerCase();
        const args = space === -1 ? "" : line.slice(space + 1).trim();
        const handled = await handleSlashCommand(service, cmd, args);
        if (handled !== null) {
          process.stdout.write(`${handled}\n\n`);
          continue;
        }
      }

      const reply = await service.ask(`cli:${Date.now()}`, line, "followUp", {
        conversational: true,
      });
      process.stdout.write(`agent> ${reply ?? "(no reply)"}\n\n`);
    }
  } finally {
    rl.close();
    await service.close();
    cleanupSessionResources();
  }
}

chat().catch(() => {
  process.stderr.write("Chat session failed; check provider credentials and state ownership.\n");
  process.exitCode = 1;
});
