import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { parseAllowedUsers, TelegramChannel } from "./channels/telegram.ts";
import { transcribeAudioFile } from "./channels/voice.ts";
import { loadConfig } from "./config.ts";
import { buildAgentModels, resolveModelSelection } from "./models.ts";
import { type AgentService, openService } from "./service.ts";
import { startWatchIngestServer, type WatchIngestServer } from "./watch/ingest.ts";

function formatStatus(service: AgentService): string {
  const hosts = service.watch.listHosts();
  const pending = service.policy.listPending();
  const watchedAgents = service.herdr?.watcher.list() ?? [];
  const hostSummary =
    hosts.length === 0
      ? "none"
      : hosts.map((h) => `${h.host} (${h.sources.join(", ") || "no sources"})`).join("; ");
  return [
    `Model: ${service.model.provider}/${service.model.modelId} (thinking: ${service.thinkingLevel})`,
    `Pending approvals: ${pending.length}`,
    `Watch hosts: ${hostSummary}`,
    `Herdr watches: ${watchedAgents.length === 0 ? "none" : watchedAgents.map((w) => w.name).join(", ")}`,
  ].join("\n");
}

async function formatUsage(service: AgentService): Promise<string> {
  const usage = await service.usage();
  const models = Object.entries(usage.models);
  if (models.length === 0) return "No model usage recorded yet.";
  return models
    .map(
      ([id, u]) =>
        `${id}: in=${u.input} out=${u.output} cacheRead=${u.cacheRead} cost=$${u.cost.total.toFixed(4)}`,
    )
    .join("\n");
}

async function main() {
  const config = loadConfig(process.cwd(), process.env);
  const { model, thinkingLevel } = resolveModelSelection(process.env, config.model);
  const stateDir = process.env.AGENT_STATE_DIR || ".state";

  let telegram: TelegramChannel | null = null;
  const service = await openService({
    directory: stateDir,
    buildModels: (credentials) =>
      buildAgentModels(credentials, model.provider, process.env, model.modelId),
    model,
    thinkingLevel,
    config,
    onSendVisual: config.channels.telegram.enabled
      ? async (png, caption) => {
          const chatId = telegram?.getLastChatId();
          if (!telegram || !chatId) {
            throw new Error("No active Telegram chat ID available for sending visual");
          }
          await telegram.sendPhoto(chatId, png, caption);
        }
      : undefined,
  });

  const report = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);

  let watchServer: WatchIngestServer | null = null;
  if (config.watch.ingest_enabled) {
    const token = process.env.WATCH_INGEST_TOKEN ?? "";
    watchServer = startWatchIngestServer({
      bind: config.watch.ingest_bind,
      port: config.watch.ingest_port,
      token,
      store: service.watch,
    });
  }

  if (config.channels.telegram.enabled) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
    const allowedUsers = parseAllowedUsers(process.env.TELEGRAM_ALLOWED_USERS);
    telegram = new TelegramChannel({
      token: botToken,
      allowedUsers,
      db: service.store.appDb,
      pollTimeoutSeconds: config.channels.telegram.poll_timeout_seconds,
      transcribeVoice: config.channels.telegram.voice.enabled
        ? (audioPath) => transcribeAudioFile(audioPath, config.channels.telegram.voice)
        : undefined,
    });

    service.policy.setApprovalRequestHandler(async (approval) => {
      await telegram?.sendApprovalPrompt(approval);
      await service.tell.notify({
        title: "Agent approval needed",
        body: approval.summary,
        level: "high",
      });
    });

    await telegram.start({
      onMessage: async (msg) => service.ask(msg.requestId, msg.text),
      onApprovalDecision: async (event) => {
        const res = await service.resolveApproval(event.approvalId, event.decision);
        if (res.reply) {
          await telegram?.sendText(event.chatId, res.reply);
        }
        return res.message;
      },
      onSlashCommand: async (command, args) => {
        switch (command) {
          case "status":
            return formatStatus(service);
          case "usage":
            return formatUsage(service);
          case "stop":
            await service.stop(args === "all");
            return "Stopped active run.";
          case "approvals": {
            const pending = service.policy.listPending();
            if (pending.length === 0) return "No pending approvals.";
            return pending.map((a) => `${a.id}: ${a.summary}`).join("\n");
          }
          case "approve": {
            if (!args) return "Usage: /approve <id>";
            const res = await service.resolveApproval(args, "approved");
            return res.reply ? `${res.message}\n\n${res.reply}` : res.message;
          }
          case "deny": {
            if (!args) return "Usage: /deny <id>";
            const res = await service.resolveApproval(args, "denied");
            return res.message;
          }
          default:
            return null;
        }
      },
    });
  } else {
    service.policy.setApprovalRequestHandler(async (approval) => {
      await service.tell.notify({
        title: "Agent approval needed",
        body: `${approval.id}: ${approval.summary}`,
        level: "high",
      });
    });
  }

  if (service.herdr) {
    service.herdr.watcher.setAlertHandler(async (event) => {
      const headline = `Herdr agent "${event.name}" is ${event.status}`;
      const body = event.tail ? `${headline}\n\n${event.tail.slice(-800)}` : headline;
      const lastChatId = telegram?.getLastChatId();
      if (telegram && lastChatId) {
        await telegram.sendText(lastChatId, body).catch(() => {});
      }
      await service.tell.notify({
        title: headline,
        body: event.tail ? event.tail.slice(-400) : headline,
        level: event.status === "blocked" ? "high" : "normal",
      });
    });
    await service.herdr.watcher.start();
  }

  let closing = false;
  const close = async () => {
    if (closing) return;
    closing = true;
    process.stdin.destroy();
    if (telegram) await telegram.stop();
    if (watchServer) watchServer.stop();
    await service.close();
    cleanupSessionResources();
  };

  process.once("SIGINT", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });

  report({
    status: "ready",
    provider: model.provider,
    model: model.modelId,
    thinkingLevel,
    telegram: Boolean(telegram),
    watchIngest: watchServer ? watchServer.url : false,
    herdr: Boolean(service.herdr),
  });

  // Headless NDJSON stdin control loop (also keeps daemon alive when running under Hum/launchd).
  const keepAliveForServices = Boolean(telegram || watchServer || service.herdr);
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
        if (!line.trim()) continue;
        try {
          const command = JSON.parse(line);
          switch (command.op) {
            case "input": {
              if (typeof command.id !== "string" || typeof command.text !== "string") {
                throw new Error("Invalid input");
              }
              const submission = await service.submit(command.id, command.text, command.mode);
              report({ status: "accepted", submission: submission.id });
              break;
            }
            case "wait":
              await service.root.waitForIdle(context);
              report({ status: "idle" });
              break;
            case "remind":
              if (typeof command.text !== "string") throw new Error("Invalid reminder");
              await service.remind(command.due, command.text, command.id);
              report({ status: "scheduled" });
              break;
            case "approve":
            case "deny": {
              if (typeof command.id !== "string") throw new Error("Invalid approval id");
              const res = await service.resolveApproval(
                command.id,
                command.op === "approve" ? "approved" : "denied",
              );
              report({ status: res.ok ? command.op : "rejected", id: command.id });
              break;
            }
            case "stop":
              if (command.background !== undefined && typeof command.background !== "boolean") {
                throw new Error("Invalid stop");
              }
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

    // If running as a background daemon with Telegram or Watch ingest, wait until SIGINT/SIGTERM.
    if (keepAliveForServices && !closing) {
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
    }
  } finally {
    await close();
  }
}

main().catch(() => {
  process.stderr.write("Agent service failed; check private configuration and state ownership.\n");
  process.exitCode = 1;
});
