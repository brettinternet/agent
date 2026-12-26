import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { handleSlashCommand } from "./channels/commands.ts";
import {
  buildUserInput,
  extractDocumentText,
  isImageDocument,
  MAX_DOWNLOAD_BYTES,
  prepareImageAttachment,
} from "./channels/media.ts";
import { loadConfig } from "./config.ts";
import { isNoReply } from "./inbox/store.ts";
import {
  buildAgentModels,
  resolveCompactionModelSelection,
  resolveDeepModelSelection,
  resolveFallbackModelRefs,
  resolveModelSelection,
} from "./models.ts";
import { openService } from "./service.ts";

async function chat() {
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
  const stateDir = process.env.AGENT_STATE_DIR || ".state";

  const service = await openService({
    directory: stateDir,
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
    onScheduleRun: (event) => {
      const text =
        event.outcome === "delivered" && event.reply
          ? event.reply
          : event.autoPaused
            ? `auto-paused after consecutive failures: ${event.error ?? "unknown error"}`
            : `failed: ${event.error ?? "unknown error"}`;
      process.stdout.write(`\n[schedule:${event.label}] ${text}\n\n`);
      return true;
    },
    onDeepJobComplete: (completion) => {
      const text =
        completion.status === "completed"
          ? completion.text || "(no reply)"
          : `failed: ${completion.error ?? "unknown error"}`;
      process.stdout.write(`\n[deep:${completion.label}] ${text}\n\n`);
    },
    onSendDraft: async (draft) => {
      process.stdout.write(`\n[draft:${draft.title} (${draft.draft.channel})]\n${draft.body}\n\n`);
    },
    onApprovalRequested: (approval) => {
      process.stdout.write(
        `\n[approval required] ${approval.id}: ${approval.summary}\nUse /approve ${approval.id} or /deny ${approval.id}\n`,
      );
    },
  });

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  process.stdout.write(
    `agent (${model.provider}/${model.modelId}, thinking=${thinkingLevel}; deep=${deep.model.provider}/${deep.model.modelId}, thinking=${deep.thinkingLevel})\nCommands: /status, /schedules, /deep <goal>, /think [level], /attach <path> [prompt], /new, /compact, /approvals, /approve <id|all>, /deny <id|all>, /ack [id|all], /usage, /stop, /quit\n\n`,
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
        if (cmd === "attach") {
          const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))(?:\s+([\s\S]+))?$/.exec(args);
          const rawPath = match?.[1] ?? match?.[2] ?? match?.[3];
          const prompt = match?.[4]?.trim() ?? "";
          if (!rawPath) {
            process.stdout.write("Usage: /attach <path> [prompt]\n\n");
            continue;
          }
          try {
            const expanded = rawPath.startsWith("~/")
              ? resolve(process.env.HOME ?? "", rawPath.slice(2))
              : resolve(rawPath);
            const info = await stat(expanded);
            if (!info.isFile() || info.size > MAX_DOWNLOAD_BYTES) {
              process.stdout.write("Attachment must be a regular file under 20 MiB.\n\n");
              continue;
            }
            const bytes = new Uint8Array(await readFile(expanded));
            const fileName = basename(expanded);
            let input: ReturnType<typeof buildUserInput>;
            if (isImageDocument(fileName)) {
              const image = await prepareImageAttachment(bytes, { filename: fileName });
              input = buildUserInput(prompt || `[Image: ${fileName}]`, [image]);
            } else {
              const extracted = await extractDocumentText(bytes, { filename: fileName });
              if (!extracted) {
                process.stdout.write(`Unsupported file type: ${fileName}\n\n`);
                continue;
              }
              const header = `[Attached file: ${fileName}]`;
              const body = extracted.text || "(no extractable text)";
              input = prompt ? `${header}\n${body}\n\n${prompt}` : `${header}\n${body}`;
            }
            const reply = await service.ask(`cli:${Date.now()}`, input, "followUp", {
              conversational: true,
            });
            if (reply && !isNoReply(reply)) {
              process.stdout.write(`agent> ${reply}\n\n`);
            } else if (!reply) {
              process.stdout.write("agent> (no reply)\n\n");
            }
          } catch (error) {
            process.stdout.write(
              `Attachment failed: ${error instanceof Error ? error.message : String(error)}\n\n`,
            );
          }
          continue;
        }
        const handled = await handleSlashCommand(service, cmd, args);
        if (handled !== null) {
          process.stdout.write(`${handled}\n\n`);
          continue;
        }
      }

      const reply = await service.ask(`cli:${Date.now()}`, line, "followUp", {
        conversational: true,
      });
      if (reply && !isNoReply(reply)) {
        process.stdout.write(`agent> ${reply}\n\n`);
      } else if (!reply) {
        process.stdout.write("agent> (no reply)\n\n");
      }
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
