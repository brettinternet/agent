import { createInterface } from "node:readline/promises";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { loadConfig } from "./config.ts";
import { buildAgentModels, resolveModelSelection } from "./models.ts";
import { openService } from "./service.ts";

async function chat() {
  const config = loadConfig(process.cwd(), process.env);
  const { model, thinkingLevel } = resolveModelSelection(process.env, config.model);
  const stateDir = process.env.AGENT_STATE_DIR || ".state";

  const service = await openService({
    directory: stateDir,
    buildModels: (credentials) =>
      buildAgentModels(credentials, model.provider, process.env, model.modelId),
    model,
    thinkingLevel,
    config,
    onApprovalRequested: (approval) => {
      process.stdout.write(
        `\n[approval required] ${approval.id}: ${approval.summary}\nUse /approve ${approval.id} or /deny ${approval.id}\n`,
      );
    },
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write(
    `agent (${model.provider}/${model.modelId}, thinking=${thinkingLevel})\nCommands: /approvals, /approve <id>, /deny <id>, /usage, /stop, /quit\n\n`,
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
      if (line === "/stop") {
        await service.stop();
        process.stdout.write("stopped.\n");
        continue;
      }
      if (line === "/approvals") {
        const list = service.policy.listPending();
        process.stdout.write(
          list.length === 0
            ? "No pending approvals.\n"
            : `${list.map((a) => `${a.id}: ${a.summary}`).join("\n")}\n`,
        );
        continue;
      }
      if (line.startsWith("/approve ") || line.startsWith("/deny ")) {
        const [cmd, id] = line.split(/\s+/);
        if (!id) continue;
        const res = await service.resolveApproval(id, cmd === "/approve" ? "approved" : "denied");
        process.stdout.write(`${res.message}\n`);
        if (res.reply) process.stdout.write(`agent> ${res.reply}\n`);
        continue;
      }
      if (line === "/usage") {
        const usage = await service.usage();
        process.stdout.write(`${JSON.stringify(usage.models, null, 2)}\n`);
        continue;
      }

      const reply = await service.ask(`cli:${Date.now()}`, line);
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
